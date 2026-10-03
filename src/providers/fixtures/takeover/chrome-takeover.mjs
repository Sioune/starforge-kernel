if (process.env.STARFORGE_TAKEOVER_TEST !== 'isolated') throw new Error('Test fixture only');
if (process.argv[2] !== 'watch' && process.env.STARFORGE_TEST_DETERMINISTIC !== '1') throw new Error('Submitted fixture must only watch');
console.log(JSON.stringify({ fixture: process.argv[2] === 'watch' ? 'collect' : process.argv[2], pid: process.pid, args: process.argv.slice(2) }));
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.env.STARFORGE_TEST_WATCH_HOLD === '1') {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./controller.mjs', import.meta.url)), 'job_tree'],
    { windowsHide: true, stdio: 'inherit' });
  child.on('exit', code => process.exit(code ?? 1));
}
