import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Codex } from '@openai/codex-sdk';
import { patchedCodexSource, patchCodexWindowsHide } from './patch-codex-windows-hide.mjs';
import { jimengNoConsoleSource } from './install-jimeng-no-console.mjs';
import { powershellExecutable } from '../src/system-tools.ts';

const root = resolve(import.meta.dirname, '..');
const win = process.platform === 'win32';
const directory = mkdtempSync(join(tmpdir(), 'starforge-no-console-'));
const probe = join(directory, 'probe.exe'), launcher = join(directory, 'guardian.exe');
const pwsh = powershellExecutable();
// Aborted SDK child pipes can close on the following I/O turn. Synchronous
// retries block that turn and keep the Windows executable/output handles open.
test.after(async () => {
  await new Promise(resolve => setTimeout(resolve, 100));
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
if (win) {
  const compiler = join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  for (const [source, output, target] of [['scripts/fixtures/no-console-probe.cs', probe, 'exe'], ['scripts/background-launcher.cs', launcher, 'winexe']]) {
    execFileSync(compiler, ['/nologo', `/target:${target}`, '/reference:System.Web.Extensions.dll', `/out:${output}`, join(root, source)], { windowsHide: true });
  }
}
test('Codex patch is exact, idempotent and refuses unknown dependency code', () => {
  const source = readFileSync(join(root, 'node_modules/@openai/codex-sdk/dist/index.js'), 'utf8');
  const original = source.replace('      windowsHide: true,\n      env,', '      env,');
  const patched = patchedCodexSource(original, '0.154.0');
  assert.match(patched, /windowsHide: true/);
  assert.equal(patchedCodexSource(patched, '0.154.0'), patched);
  assert.throws(() => patchedCodexSource(patched, '0.155.0'));
  assert.throws(() => patchedCodexSource(original + '\n// changed', '0.154.0'));
  if (win) assert.equal(patchCodexWindowsHide(root, true).patched, false);
});
test('Jimeng patch fails closed for unknown entries', () => {
  assert.throws(() => jimengNoConsoleSource('Start-Process anything'));
});
test('Jimeng shared controller patch protects both entries and is idempotent', () => {
  const source = `$ErrorActionPreference = "Stop"\n$Process = Start-Process -FilePath $Node \`\n    -ArgumentList $DirectArgs \`\n    -WorkingDirectory $Root \`\n    -WindowStyle Hidden \`\n    -RedirectStandardOutput $OutPath \`\n    -RedirectStandardError $ErrPath \`\n    -PassThru\n$Process.WaitForExit()\n$Process = Start-Process -FilePath $Codex \`\n  -ArgumentList $Arguments \`\n  -WorkingDirectory $Root \`\n  -WindowStyle Hidden \`\n  -RedirectStandardInput $PromptPath \`\n  -RedirectStandardOutput $OutPath \`\n  -RedirectStandardError $ErrPath \`\n  -PassThru\n$Process.WaitForExit()`;
  const patched = jimengNoConsoleSource(source);
  assert.equal(jimengNoConsoleSource(patched), patched);
  assert.equal(patched.match(/Start-NoConsoleProcess/g).length, 2);
  assert.equal(patched.match(/Wait-NoConsoleProcess/g).length, 2);
  assert.match(patched, /-InputPath \$PromptPath/);
});
test('GUI guardian creates no console and preserves exit code and both output streams', { skip: !win }, async () => {
  const config = join(directory, 'guardian.json'), logs = join(directory, 'guardian-logs');
  writeFileSync(config, JSON.stringify({ executable: probe, arguments: '"中文 空格"', cwd: directory, logDirectory: logs }));
  const bytes = readFileSync(launcher), pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt16LE(pe + 24 + 68), 2, 'launcher must use Windows GUI subsystem');
  const child = spawn(launcher, [config], { stdio: 'ignore' }); // deliberately no windowsHide
  assert.deepEqual(await once(child, 'exit'), [23, null]);
  const result = JSON.parse(readFileSync(join(logs, 'stdout.log'), 'utf8').trim());
  assert.equal(result.console, 0);
  assert.deepEqual(result.args, ['中文 空格']);
  assert.match(readFileSync(join(logs, 'stderr.log'), 'utf8'), /stderr-preserved/);
});
test('PowerShell helper preserves real PID, Unicode arguments/input and output without console', { skip: !win }, () => {
  const input = join(directory, 'input.txt'), out = join(directory, 'ps.out'), err = join(directory, 'ps.err');
  const payload = '中文输入'.repeat(20000);
  writeFileSync(input, payload);
  const quote = value => `'${value.replaceAll("'", "''")}'`;
  const command = `. ${quote(join(root, 'scripts/start-no-console-process.ps1'))}; $p = Start-NoConsoleProcess -FilePath ${quote(probe)} -Arguments @('中文 空格','引号"反斜杠\\') -WorkingDirectory ${quote(directory)} -InputPath ${quote(input)} -OutputPath ${quote(out)} -ErrorPath ${quote(err)}; Wait-NoConsoleProcess $p; if ($p.ExitCode -ne 23) { throw 'exit code changed' }; $p.Id`;
  assert.match(execFileSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, encoding: 'utf8' }), /\d+/);
  const result = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(result.console, 0); assert.equal(result.input, payload);
  assert.deepEqual(result.args, ['中文 空格', '引号"反斜杠\\']);
  assert.match(readFileSync(err, 'utf8'), /stderr-preserved/);
});
test('actual Codex SDK launches fake provider windowlessly and keeps request/model/schema intact', { skip: !win }, async () => {
  const client = new Codex({ codexPathOverride: probe });
  const result = await client.startThread({ model: 'original-model', sandboxMode: 'read-only', skipGitRepoCheck: true }).run('中文输入', { outputSchema: { type: 'object', properties: {}, additionalProperties: false } });
  const body = JSON.parse(result.finalResponse);
  assert.equal(body.console, 0); assert.equal(body.input, '中文输入');
  assert.ok(body.args.includes('original-model')); assert.ok(body.args.includes('read-only'));
  assert.ok(body.args.includes('--output-schema')); assert.equal(result.items.length, 1);
});
test('actual Codex SDK abort still terminates the same fake provider', { skip: !win }, async () => {
  const pidPath = join(directory, 'abort.pid');
  const client = new Codex({ codexPathOverride: probe, env: { ...process.env, STARFORGE_PROBE_PID: pidPath } });
  const abort = new AbortController();
  const streamed = await client.startThread({ skipGitRepoCheck: true }).runStreamed('abort-test', { signal: abort.signal });
  await assert.rejects(async () => { for await (const event of streamed.events) { if (event.type === 'thread.started') abort.abort(); } });
  assert.ok(existsSync(pidPath));
  const pid = Number(readFileSync(pidPath, 'utf8'));
  // The SDK's generator has awaited child exit when its abort rejects.
  assert.throws(() => process.kill(pid, 0));
});
