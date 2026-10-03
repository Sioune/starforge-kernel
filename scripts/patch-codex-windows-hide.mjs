import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const originalHash = 'd62ed107033bdba802b283c77d875e4bec3deb2704a910bb7e3f95059473b16f';
const original = 'const child = spawn(this.executablePath, commandArgs, {\n      env,\n      signal: args.signal\n    });';
const replacement = original.replace('      env,', '      windowsHide: true,\n      env,');
const hash = value => createHash('sha256').update(value).digest('hex');
// Exact, reviewed dependency patch. Refuse unknown SDK contents instead of
// silently dropping cancellation, identity binding or output handling.
export function patchedCodexSource(source, version) {
  if (version !== '0.154.0') throw new Error('Revalidate Windows launch patch for new Codex SDK version');
  if (source.includes(replacement) && hash(source.replace(replacement, original)) === originalHash) return source;
  if (hash(source) !== originalHash || !source.includes(original)) throw new Error('Unrecognized Codex SDK launch implementation');
  return source.replace(original, replacement);
}
export function patchCodexWindowsHide(root, check = false) {
  const directory = resolve(root, 'node_modules/@openai/codex-sdk');
  const version = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8')).version;
  const path = resolve(directory, 'dist/index.js'), source = readFileSync(path, 'utf8');
  const patched = patchedCodexSource(source, version);
  if (check && patched !== source) throw new Error('Codex SDK background launch patch not installed');
  if (!check && patched !== source) writeFileSync(path, patched);
  return { version, sha256: hash(patched), patched: patched !== source };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && process.platform === 'win32') {
  console.log(JSON.stringify(patchCodexWindowsHide(resolve(import.meta.dirname, '..'), process.argv.includes('--check'))));
}
