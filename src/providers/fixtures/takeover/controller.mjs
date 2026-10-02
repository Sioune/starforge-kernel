import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.env.STARFORGE_TAKEOVER_TEST !== 'isolated') throw new Error('Test fixture only');
if (process.argv[2] === 'leaf') {
  setInterval(() => {}, 1000);
} else if (process.argv[2] === 'job_tree') {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'leaf'], { windowsHide: true, stdio: 'ignore' });
  child.on('spawn', () => console.log(JSON.stringify({ fixture: 'tree', pid: process.pid, childPid: child.pid })));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ fixture: 'prepare', jobId: process.argv[2] }));
}
