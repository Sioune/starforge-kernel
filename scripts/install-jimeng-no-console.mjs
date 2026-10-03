import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const helper = `. 'C:\\Starforge\\current\\scripts\\start-no-console-process.ps1'`;
const replacements = [
  [`$Process = Start-Process -FilePath $Node \n    -ArgumentList $DirectArgs \n    -WorkingDirectory $Root \n    -WindowStyle Hidden \n    -RedirectStandardOutput $OutPath \n    -RedirectStandardError $ErrPath \n    -PassThru`,
   `$Process = Start-NoConsoleProcess -FilePath $Node -Arguments $DirectArgs -WorkingDirectory $Root -OutputPath $OutPath -ErrorPath $ErrPath`],
  [`$Process = Start-Process -FilePath $Codex \n  -ArgumentList $Arguments \n  -WorkingDirectory $Root \n  -WindowStyle Hidden \n  -RedirectStandardInput $PromptPath \n  -RedirectStandardOutput $OutPath \n  -RedirectStandardError $ErrPath \n  -PassThru`,
   `$Process = Start-NoConsoleProcess -FilePath $Codex -Arguments $Arguments -WorkingDirectory $Root -InputPath $PromptPath -OutputPath $OutPath -ErrorPath $ErrPath`],
];
export function jimengNoConsoleSource(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  let next = source.replaceAll('\r\n', '\n');
  for (const [pattern, replacement] of replacements) {
    const original = pattern.replaceAll(' \n', ' `\n');
    if (next.includes(replacement)) continue;
    if (next.split(original).length !== 2) throw new Error('Unrecognized Jimeng background launch entry');
    next = next.replace(original, replacement);
  }
  if (!next.includes(helper)) {
    const marker = '$ErrorActionPreference = "Stop"';
    if (!next.includes(marker)) throw new Error('Jimeng script startup marker missing');
    next = next.replace(marker, `${marker}\n${helper}`);
  }
  next = next.replaceAll('$Process.WaitForExit()', 'Wait-NoConsoleProcess -Child $Process');
  if (/Start-Process|\$Process\.WaitForExit\(\)/u.test(next)) throw new Error('Unprotected Jimeng launch remains');
  return next.replaceAll('\n', newline);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Explicit Jimeng script path required');
  const path = resolve(process.argv[2]);
  const next = jimengNoConsoleSource(readFileSync(path, 'utf8'));
  if (!process.argv.includes('--check')) writeFileSync(path, next);
}
