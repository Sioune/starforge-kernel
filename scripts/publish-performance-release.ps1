param([Parameter(Mandatory=$true)][string]$Plan,[int]$WaitMinutes=60)
$ErrorActionPreference='Stop'
function FileSha256([string]$path) {
  $hash=[Security.Cryptography.SHA256]::Create();$stream=[IO.File]::OpenRead([IO.Path]::GetFullPath($path))
  try{return ([BitConverter]::ToString($hash.ComputeHash($stream))).Replace('-','').ToLowerInvariant()}finally{$stream.Dispose();$hash.Dispose()}
}
$binding=Get-Content -LiteralPath $Plan -Raw | ConvertFrom-Json
$planHash=FileSha256 $Plan
$guard=Join-Path $PSScriptRoot 'performance-release-guard.mjs'
$listenerHelper=Join-Path $PSScriptRoot 'tcp-listener-owners.ps1'
if($binding.helperHashes.'tcp-listener-owners.ps1' -notmatch '^[a-f0-9]{64}$' -or (FileSha256 $listenerHelper) -ne $binding.helperHashes.'tcp-listener-owners.ps1'){throw 'Verified listener helper changed'}
. $listenerHelper
$node=$binding.node
function Guard([string]$mode,[string]$file='') {
  if((FileSha256 $Plan) -ne $planHash){throw 'Release plan changed during publication'}
  foreach($proof in $binding.helperHashes.PSObject.Properties){
    if($proof.Name -notin @('performance-release-guard.mjs','release-source-fingerprint.mjs','publish-performance-release.ps1','final-api-stop.ps1','tcp-listener-owners.ps1')){throw 'Unexpected release helper'}
    if((FileSha256 (Join-Path $PSScriptRoot $proof.Name)) -ne $proof.Value){throw 'Verified release helper changed'}
  }
  $items=@('--disable-warning=ExperimentalWarning',$guard,$mode,$Plan)
  if($file){$items+=$file}
  # WinPS can turn native stderr into a terminating error before its stdout exit
  # proof is parsed. Inspect the native exit code and structured stdout ourselves;
  # restore strict PowerShell errors immediately after this one native command.
  $priorPreference=$ErrorActionPreference
  try{$ErrorActionPreference='Continue';$result=& $node @items 2>$null;$guardExit=$LASTEXITCODE}finally{$ErrorActionPreference=$priorPreference}
  if($guardExit -ne 0 -or !$result){
    if($mode -eq 'stop-verified-host'){
      $exitOutcome=$null;try{$exitOutcome=$result | ConvertFrom-Json}catch{}
      if($exitOutcome.verifiedApiExited -and $exitOutcome.pid -gt 0 -and $exitOutcome.birth -match '^\d+$' -and $exitOutcome.commandSha256 -match '^[a-f0-9]{64}$'){$script:maintenanceStarted=$true}
    }
    throw "Release guard failed: $mode"
  }
  return ($result | ConvertFrom-Json)
}
function Supervisor([string]$action) {
  & $node --disable-warning=ExperimentalWarning (Join-Path $binding.current 'scripts/service-supervisor.mjs') $binding.config $action | Out-Null
  if($LASTEXITCODE -ne 0){throw 'Verified service control failed'}
}
function CurrentJunction([string]$expected) {
  $item=Get-Item -LiteralPath $binding.current
  if($item.LinkType -ne 'Junction' -or [IO.Path]::GetFullPath([string]$item.Target).TrimEnd('\') -ne [IO.Path]::GetFullPath($expected).TrimEnd('\')){throw 'Current junction target changed'}
  return $item
}
function RestoreMissingCurrent {
  if(Test-Path -LiteralPath $binding.current){return $false}
  if(!$script:switched -or $script:candidateStartAttempted){throw 'Missing current pointer requires verified manual recovery'}
  $proof=Guard 'restore-missing-pointer-proof'
  if(!$proof.restorePreviousPointer -or !$proof.stopped -or $proof.processMutations -ne 0){throw 'Original API stop proof unavailable'}
  $rollback=Get-Item -LiteralPath $binding.rollback
  if($rollback.LinkType -ne 'Junction' -or [IO.Path]::GetFullPath([string]$rollback.Target).TrimEnd('\') -ne [IO.Path]::GetFullPath($binding.previous).TrimEnd('\')){throw 'Rollback junction target changed'}
  New-Item -ItemType Junction -Path $binding.current -Target $binding.previous | Out-Null
  $script:switched=$false
  return $true
}
function StopHost([string]$snapshot) {
  $script:lastFencedSnapshot=$null
  $receipt=$snapshot+'.api-exit.json'
  try {$stop=Guard 'stop-verified-host' $snapshot}finally{
    # The same native handle writes this durable receipt before returning. A
    # subsequent control/IPC failure still enters full maintenance recovery.
    if(Test-Path -LiteralPath $receipt){
      $exitProof=Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
      if(!$exitProof.exited -or $exitProof.pid -le 0 -or !$exitProof.birth -or !$exitProof.commandSha256){throw 'Invalid verified API exit receipt'}
      $script:maintenanceStarted=$true
    }
  }
  if(!$stop.stopped){if($stop.busy -and $stop.resumed){return $false};throw 'Final API stop has no outcome proof'}
  $script:maintenanceStarted=$true
  if($stop.fencedSnapshot){
    $expectedFrozen=[IO.Path]::GetFullPath($snapshot+'.fenced-snapshot.json')
    if([IO.Path]::GetFullPath([string]$stop.fencedSnapshot) -ne $expectedFrozen -or $stop.fencedSnapshotSha256 -notmatch '^[a-f0-9]{64}$'){throw 'Frozen baseline identity changed'}
    if(!(Test-Path -LiteralPath $expectedFrozen) -or (FileSha256 $expectedFrozen) -ne $stop.fencedSnapshotSha256){throw 'Frozen baseline bytes changed'}
    $script:lastFencedSnapshot=$expectedFrozen
  }elseif(!$stop.alreadyExited){throw 'Verified API stop did not provide its frozen baseline'}
  $deadline=[DateTime]::UtcNow.AddSeconds(30)
  while(@(Get-StarforgeListenerOwners 8788).Count -gt 0) {
    if([DateTime]::UtcNow -gt $deadline){throw 'Verified API host did not stop'}
    Start-Sleep -Milliseconds 250
  }
  return $true
}
function StartHost {
  Supervisor 'start'
  $deadline=[DateTime]::UtcNow.AddSeconds(60)
  do {
    try {$health=Invoke-RestMethod ($binding.origin+'/api/health') -TimeoutSec 3; if($health.ok){return $health}}catch{}
    if((Get-ScheduledTask -TaskName $binding.taskName).State -ne 'Running'){Start-ScheduledTask -TaskName $binding.taskName}
    if([DateTime]::UtcNow -gt $deadline){throw 'API startup health failed'}
    Start-Sleep -Milliseconds 500
  }while($true)
}
function OriginalRuntimeFlagsMatch($health) {
  if(!$health.ok){return $false}
  $flags=Get-Content -LiteralPath (Join-Path $binding.backup 'original-flags.json') -Raw | ConvertFrom-Json
  foreach($pair in @(@('KERNEL_BACKGROUND_AUTOMATION_ENABLED','backgroundAutomationEnabled'),@('KERNEL_DISTRIBUTION_AUTOMATION_ENABLED','distributionAutomationEnabled'),@('KERNEL_JIMENG_AUTO_TAKEOVER','jimengAutoTakeoverEnabled'))){if($health.runtime.($pair[1]) -ne $flags.($pair[0])){return $false}}
  return $true
}
Guard 'preflight' | Out-Null
CurrentJunction $binding.previous | Out-Null
Guard 'begin' | Out-Null
if(Test-Path -LiteralPath $binding.rollback){throw 'Rollback junction name already exists'}
$before=Join-Path $binding.backup 'before.json'
if(Test-Path -LiteralPath $before){throw 'A prior deployment baseline exists; do not replay it'}
Export-ScheduledTask -TaskName $binding.taskName | Set-Content -LiteralPath (Join-Path $binding.backup 'scheduled-task.xml') -Encoding utf8
Copy-Item -LiteralPath $binding.config -Destination (Join-Path $binding.backup 'service-supervisor.json')
$environmentChanged=$false; $maintenanceStarted=$false; $switched=$false; $candidateStartAttempted=$false
try {
  $deadline=[DateTime]::UtcNow.AddMinutes($WaitMinutes)
  $attempt=0
  do {
    if([DateTime]::UtcNow -gt $deadline){throw 'Natural idle wait expired; production remains running'}
    Guard 'preflight' | Out-Null
    $first=Guard 'idle' (Join-Path $binding.backup 'idle-1.json')
    if(!$first.idle){Start-Sleep -Seconds 10; continue}
    Start-Sleep -Seconds 3
    $second=Guard 'idle' (Join-Path $binding.backup 'idle-2.json')
    if(!$second.idle){Start-Sleep -Seconds 10; continue}
    Guard 'two-idle' | Out-Null
    $environmentChanged=$true; Guard 'disable-env' | Out-Null
    $final=Guard 'idle' (Join-Path $binding.backup 'idle-final.json')
    if(!$final.idle){Guard 'restore-env' | Out-Null; $environmentChanged=$false; Start-Sleep -Seconds 10; continue}
    $attempt++
    $attemptSnapshot=Join-Path $binding.backup ('attempt-'+$attempt.ToString('0000')+'-snapshot.json')
    Guard 'snapshot' $attemptSnapshot | Out-Null
    if(!(StopHost $attemptSnapshot)){
      Guard 'restore-env' | Out-Null; $environmentChanged=$false
      Start-Sleep -Seconds 10; continue
    }
    if(!$script:lastFencedSnapshot){throw 'Initial publication requires its verified frozen baseline'}
    Copy-Item -LiteralPath $script:lastFencedSnapshot -Destination $before
    break
  }while($true)
  # A last-moment admission must be detected before any pointer change. Its
  # original jobs, ownership, payment records and packages are never reset.
  Guard 'verify' $before | Out-Null
  Guard 'backup' | Out-Null
  $retained=0
  foreach($file in Get-ChildItem -LiteralPath (Join-Path $binding.previous 'dist/web/assets') -File) {
    $target=Join-Path $binding.candidate ('dist/web/assets/'+$file.Name)
    if(!(Test-Path -LiteralPath $target)){Copy-Item -LiteralPath $file.FullName -Destination $target;$retained++}
    elseif((FileSha256 $target) -ne (FileSha256 $file.FullName)){throw 'Conflicting historical web resource'}
  }
  Guard 'preflight' | Out-Null
  CurrentJunction $binding.previous | Out-Null
  Rename-Item -LiteralPath $binding.current -NewName ([IO.Path]::GetFileName($binding.rollback))
  $switched=$true
  New-Item -ItemType Junction -Path $binding.current -Target $binding.candidate | Out-Null
  $candidateStartAttempted=$true
  $health=StartHost
  if($health.runtime.backgroundAutomationEnabled -or $health.runtime.distributionAutomationEnabled -or $health.runtime.jimengAutoTakeoverEnabled){throw 'Acceptance automation must remain off'}
  Start-Sleep -Seconds 3
  Guard 'accept' $before | Out-Null
  $acceptanceStop=Join-Path $binding.backup 'acceptance-stop-snapshot.json'
  Guard 'snapshot' $acceptanceStop | Out-Null
  if(!(StopHost $acceptanceStop)){throw 'New work requires natural idle before restoring runtime flags'}
  Guard 'restore-env' | Out-Null; $environmentChanged=$false
  $health=StartHost
  if(!(OriginalRuntimeFlagsMatch $health)){throw 'Original runtime flags not restored'}
  if(!$health.processPriority.normal){throw 'API priority is not normal'}
  $result=@{published=$true;revision=$binding.revision;previousRevision=$binding.baseRevision;configurationRestored=$true;retainedOldChunks=$retained;readOnlyAcceptance=$true;at=[DateTime]::UtcNow.ToString('o')}
  $result | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $binding.backup 'deployment-result.json') -Encoding utf8
  $result | ConvertTo-Json
}catch {
  $failure=$_
  $recoveryFile=Join-Path $binding.backup 'recovery-state.json'
  # A completed restore consumes the write intent. A later prewrite rejection
  # must never reuse it to overwrite a user's new environment bytes.
  $environmentChanged=(Guard 'environment-change-state').pending
  $recoveryJson=@{environmentChanged=$environmentChanged;maintenanceStarted=$maintenanceStarted;switched=$switched} | ConvertTo-Json
  [IO.File]::WriteAllText($recoveryFile,$recoveryJson,[Text.UTF8Encoding]::new($false))
  $recovery=Guard 'recovery-plan' $recoveryFile
  if($recovery.restoreEnvironment -and (Test-Path -LiteralPath (Join-Path $binding.backup 'production.env'))){Guard 'restore-env' | Out-Null; $environmentChanged=$false}
  if($recovery.restorePreviousPointer -and !(Test-Path -LiteralPath $binding.current)){
    if(RestoreMissingCurrent){$recovery.restorePreviousPointer=$false}
  }
  if($recovery.stopVerifiedHost){
    try {
      $recoveryStop=Join-Path $binding.backup 'recovery-stop-snapshot.json'
      Guard 'snapshot' $recoveryStop | Out-Null
      if(!(StopHost $recoveryStop)){throw 'New work in recovery'}
    }catch {
      @{published=$false;rolledBack=$false;configurationBytesRestored=$true;runtimeConfigurationRestored=$false;requiresVerifiedApiHost=$true;at=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $binding.backup 'pending-safe-recovery.json') -Encoding utf8
      Supervisor 'start'; throw 'Rollback awaits natural idle or verifiable API OS ownership; original environment bytes restored, pointer retained and no unverified process was killed'
    }
    if($recovery.restorePreviousPointer){
      if(Test-Path -LiteralPath $binding.current){
        # Delete only this verified junction object, never its target or a tree.
        $junction=CurrentJunction $binding.candidate; $junction.Delete()
      }
      New-Item -ItemType Junction -Path $binding.current -Target $binding.previous | Out-Null
    }
  }
  $recoveredHealth=StartHost
  $runtimeRestored=!(Test-Path -LiteralPath (Join-Path $binding.backup 'original-flags.json')) -or (OriginalRuntimeFlagsMatch $recoveredHealth)
  @{published=$false;rolledBack=$switched;configurationRestored=$runtimeRestored;configurationBytesRestored=$true;runtimeConfigurationRestored=$runtimeRestored;at=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $binding.backup 'failed-deployment.json') -Encoding utf8
  if(!$runtimeRestored){throw 'Original environment bytes restored; running host flags require verified natural idle and safe restart'}
  throw $failure
}
