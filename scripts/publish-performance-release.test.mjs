import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execute = promisify(execFile);
const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');

test('Windows publisher restores only an exact previous junction after candidate junction creation fails', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const root = join(process.env.PUBLIC || 'C:/Users/Public', 'Documents'), directory = mkdtempSync(join(root, 'starforge-pointer-recovery-'));
  const script = join(directory, 'fixture.ps1');
  writeFileSync(script, `
$ErrorActionPreference='Stop'
$fixture=[IO.Path]::GetFullPath($PSScriptRoot)
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($env:SF_FIXTURE_PUBLISHER,[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Publisher syntax invalid'}
$function=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'RestoreMissingCurrent'},$false)
Invoke-Expression $function.Extent.Text
$binding=@{current=(Join-Path $fixture 'current');previous=(Join-Path $fixture 'previous');rollback=(Join-Path $fixture 'rollback')}
New-Item -ItemType Directory -Path $binding.previous | Out-Null
[IO.File]::WriteAllText((Join-Path $binding.previous 'business-selection.txt'),'original-selected-job-run')
$script:switched=$true;$script:candidateStartAttempted=$false;$script:proofAllowed=$true
function Guard { if(!$script:proofAllowed){throw 'Native stop proof not established'};return @{restorePreviousPointer=$true;stopped=$true;processMutations=0} }
try {
  New-Item -ItemType Junction -Path $binding.current -Target $binding.previous | Out-Null
  Rename-Item -LiteralPath $binding.current -NewName 'rollback'
  $phaseFailed=$false
  try {New-Item -ItemType Junction -Path $binding.current -Target (Join-Path $fixture 'nonexistent-candidate') | Out-Null}catch{$phaseFailed=$true}
  if(!$phaseFailed){throw 'Candidate junction fixture did not fail'}
  if(!(RestoreMissingCurrent)){throw 'Missing pointer was not restored'}
  $restored=Get-Item -LiteralPath $binding.current
  if($restored.LinkType -ne 'Junction' -or [IO.Path]::GetFullPath([string]$restored.Target) -ne [IO.Path]::GetFullPath($binding.previous)){throw 'Wrong pointer restoration'}
  if([IO.File]::ReadAllText((Join-Path $binding.previous 'business-selection.txt')) -ne 'original-selected-job-run'){throw 'Previous target content changed'}
  $restored.Delete();$script:switched=$true;$script:proofAllowed=$false
  $refused=$false;try{RestoreMissingCurrent | Out-Null}catch{$refused=$true}
  if(!$refused -or (Test-Path -LiteralPath $binding.current)){throw 'Unproven missing pointer recovery was not refused'}
  $script:proofAllowed=$true;$script:candidateStartAttempted=$true
  $refused=$false;try{RestoreMissingCurrent | Out-Null}catch{$refused=$true}
  if(!$refused -or (Test-Path -LiteralPath $binding.current)){throw 'Post-start missing pointer recovery was not refused'}
}finally {
  foreach($path in @($binding.current,$binding.rollback)){
    if(Test-Path -LiteralPath $path){
      $item=Get-Item -LiteralPath $path
      if($item.LinkType -ne 'Junction' -or ![IO.Path]::GetFullPath([string]$item.Target).StartsWith($fixture+'\\',[StringComparison]::OrdinalIgnoreCase)){throw 'Unsafe fixture junction cleanup'}
      $item.Delete()
    }
  }
}
exit 0
`);
  try {
    const result = await execute(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true, timeout: 15000, env: { ...process.env, SF_FIXTURE_PUBLISHER: join(import.meta.dirname, 'publish-performance-release.ps1') },
    });
    assert.equal(result.stderr, '');
  } finally {
    const local = relative(resolve(root), resolve(directory)); assert.match(local, /^starforge-pointer-recovery-[^/\\]+$/u);
    rmSync(directory, { recursive: true, force: true });
  }
});
