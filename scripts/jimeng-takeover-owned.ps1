param(
  [Parameter(Mandatory = $true)][ValidatePattern('^jta_[A-Za-z0-9-]+$')][string]$AttemptId,
  [Parameter(Mandatory = $true)][string]$TakeoverScript,
  [string]$DeterministicScript = '',
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9_-]+$')][string]$JobId,
  [ValidateSet('Codex', 'DeepSeekCompatible')][string]$ControllerMode = 'Codex',
  [string]$Model = 'gpt-5.6-sol',
  [Parameter(Mandatory = $true)][string]$KernelApi,
  [int]$CdpPort = 9222,
  [ValidateSet('A', 'B')][string]$WorkerSlot = 'A',
  [string]$ProfileDir = 'chrome-profile'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'start-no-console-process.ps1')

# Startup handshake: no Chrome, network task mutation or model invocation before durable PID binding.
# A server crash before the READY line closes stdin: an unregistered wrapper exits harmlessly.
$ReadyLine = [Console]::ReadLine()
if ($ReadyLine -cne "STARFORGE_JIMENG_READY:$AttemptId") { exit 71 }

# A missing/malformed API result is not a new task. Never let default/null fields
# fall through to a paid-capable preparation controller.
function Test-ActiveBoundTask($CurrentTask) {
  if (-not $CurrentTask -or [string]$CurrentTask.id -cne $JobId) { throw 'Task response missing or identity changed; refusing takeover.' }
  if ([string]$CurrentTask.workerSlot -cne $WorkerSlot) { throw 'Task worker binding missing or changed; refusing takeover.' }
  $State = [string]$CurrentTask.state
  if ($State -in @('completed', 'failed', 'cancelled', 'paused', 'awaiting_manual')) { return $false }
  if ($State -notin @('awaiting_browser', 'filling', 'auto_confirming', 'awaiting_confirmation', 'submitted', 'awaiting_collection', 'collecting_result', 'blocked_setup', 'blocked_interference')) {
    throw 'Task state missing or unknown; refusing takeover.'
  }
  if ($State -in @('auto_confirming', 'awaiting_confirmation') -and [string]$CurrentTask.confirmationDecision -eq 'manual_required' -and -not (Test-SubmittedTask $CurrentTask)) { return $false }
  return $true
}
function Test-SubmittedTask($CurrentTask) {
  return [bool]$CurrentTask.submissionAttempt -or [bool]$CurrentTask.submittedAt -or [string]$CurrentTask.state -in @('submitted', 'awaiting_collection', 'collecting_result') -or
    [string]$CurrentTask.automation.checkpoint -in @('submitted', 'conversation_renamed', 'result_watch_installed', 'result_detected', 'result_collected')
}

$OriginalScript = (Resolve-Path -LiteralPath $TakeoverScript -ErrorAction Stop).Path
$ScriptDir = Split-Path -Parent $OriginalScript
$ProjectRoot = Split-Path -Parent $ScriptDir
$TaskResponse = Invoke-RestMethod -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
$Task = $TaskResponse.task
if (-not (Test-ActiveBoundTask $Task)) { exit 0 }
$Submitted = Test-SubmittedTask $Task

# Start only this slot's existing profile. Chrome must be outside the short-lived controller job,
# so it remains open between checkpoints and is never closed with the controller descendants.
$CdpUrl = "http://127.0.0.1:$CdpPort"
$CdpReady = $false
try { Invoke-RestMethod -Uri "$CdpUrl/json/version" -TimeoutSec 2 | Out-Null; $CdpReady = $true } catch {}
if (-not $CdpReady) { & (Join-Path $ScriptDir 'start-chrome.ps1') -Port $CdpPort -ProfileDir $ProfileDir | Out-Null }

# Keep the spawned controller tree inside a kill-on-close Job Object. If the wrapper dies,
# Codex/Node descendants cannot remain alive after the durable owner PID is released.
# Existing Chrome was started before this assignment and is deliberately not in this job.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StarforgeTakeoverJob {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
    public long ProcessTime; public long JobTime; public uint Flags; public UIntPtr MinWorking; public UIntPtr MaxWorking;
    public uint ActiveLimit; public UIntPtr Affinity; public uint Priority; public uint Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct Counters { public ulong ReadOp, WriteOp, OtherOp, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
    public BasicLimit Basic; public Counters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr value, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static IntPtr Attach() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    var limit = new ExtendedLimit(); limit.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(typeof(ExtendedLimit)); IntPtr memory = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(limit, memory, false);
      if (!SetInformationJobObject(job, 9, memory, (uint)size) || !AssignProcessToJobObject(job, GetCurrentProcess()))
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(memory); }
    return job; // intentionally held until process exit; never inherited by child processes
  }
}
'@
$ControllerJobHandle = [StarforgeTakeoverJob]::Attach()
if ($ControllerJobHandle -eq [IntPtr]::Zero) { throw 'Controller process isolation failed.' }

# Browser startup and OS isolation may have taken time. Cancellation, binding
# changes or a newly persisted submission must take precedence over that snapshot.
$TaskResponse = Invoke-RestMethod -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
$Task = $TaskResponse.task
if (-not (Test-ActiveBoundTask $Task)) { exit 0 }
if ($Submitted -and -not (Test-SubmittedTask $Task)) { throw 'Submission evidence disappeared; refusing to prepare again.' }
$Submitted = Test-SubmittedTask $Task

if (-not $Submitted -and -not $DeterministicScript) {
  # Existing pre-submission controller/configuration is passed through unchanged.
  & $OriginalScript -JobId $JobId -ControllerMode $ControllerMode -Model $Model -KernelApi $KernelApi `
    -CdpPort $CdpPort -WorkerSlot $WorkerSlot -ProfileDir $ProfileDir -SkipChromeStart
  exit $LASTEXITCODE
}

# Submitted means collection only, even if an obsolete task state says filling.
# Do not call the legacy Codex prompt containing prepare/submit instructions for this phase.
$WatchScript = Join-Path $ScriptDir 'chrome-takeover.mjs'
if ($DeterministicScript) {
  $WatchScript = (Resolve-Path -LiteralPath $DeterministicScript -ErrorAction Stop).Path
  $env:STARFORGE_JIMENG_BROWSER_ROOT = $ProjectRoot
}
if ($ControllerMode -eq 'Codex') {
  $PinnedCodex = Join-Path (Split-Path -Parent $PSScriptRoot) 'node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe'
  $Codex = if ($env:KERNEL_JIMENG_CODEX_PATH) { $env:KERNEL_JIMENG_CODEX_PATH } else { $PinnedCodex }
  if (-not (Test-Path -LiteralPath $Codex -PathType Leaf)) { throw "Codex CLI missing: $Codex" }
  $WorkDir = Join-Path $ProjectRoot 'work'
  $OutputDir = Join-Path $ProjectRoot 'outputs'
  New-Item -ItemType Directory -Force -Path $WorkDir, $OutputDir | Out-Null
  $PromptPath = Join-Path $WorkDir "collect-$AttemptId.txt"
  $Prompt = @"
This is the Codex collection-only controller for Starforge Jimeng task $JobId, worker $WorkerSlot.
The kernel checkpoint is state=$($Task.state), checkpoint=$($Task.automation.checkpoint), submittedAt=$($Task.submittedAt).
The existing browser model is $($Task.browserModel). Preserve this task and its account/profile; do not reconfigure it.
Review this checkpoint and reply with a short acknowledgement that only the existing submitted result may be watched/collected.
Do not call any tools, run shell commands, open a browser, create conversations, upload, prepare, submit, click generation or spend credits.
After your acknowledgement, the deterministic wrapper alone executes the appropriate verified checkpoint. Never edit its code or invent a submission from an older same-prompt record.
If details are insufficient, report the uncertainty; do not propose or execute a fresh submission.
"@
  Set-Content -LiteralPath $PromptPath -Value $Prompt -Encoding utf8
  $OutPath = Join-Path $OutputDir "collect-$AttemptId.out.log"
  $ErrPath = Join-Path $OutputDir "collect-$AttemptId.err.log"
  $CodexArgs = @('exec', '--skip-git-repo-check', '-C', $ProjectRoot, '-m', $Model, '-s', 'read-only', '-')
  $ControllerProcess = Start-NoConsoleProcess -FilePath $Codex -Arguments $CodexArgs -WorkingDirectory $ProjectRoot `
    -InputPath $PromptPath -OutputPath $OutPath -ErrorPath $ErrPath
  Wait-NoConsoleProcess -Child $ControllerProcess
  if ($ControllerProcess.ExitCode -ne 0) { exit $ControllerProcess.ExitCode }
}

# Re-read immediately before collection. A user cancellation is never overridden by a stale launch.
$LatestResponse = Invoke-RestMethod -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
if (-not (Test-ActiveBoundTask $LatestResponse.task)) { exit 0 }
if ($DeterministicScript -and -not (Test-SubmittedTask $LatestResponse.task)) {
  $Action = if ([string]$LatestResponse.task.state -in @('awaiting_confirmation', 'auto_confirming')) { 'submit' } else { 'prepare' }
  $Node = (Get-Command node -ErrorAction Stop).Source
  & $Node $WatchScript $Action --jobId $JobId --kernelApi $KernelApi --cdpUrl $CdpUrl --workerSlot $WorkerSlot --profileDir $ProfileDir
  exit $LASTEXITCODE
}
if (-not (Test-SubmittedTask $LatestResponse.task)) { throw 'Submission evidence disappeared; refusing collection on an unverified task.' }
$Node = (Get-Command node -ErrorAction Stop).Source
& $Node $WatchScript watch --jobId $JobId --kernelApi $KernelApi --cdpUrl $CdpUrl --workerSlot $WorkerSlot --profileDir $ProfileDir
exit $LASTEXITCODE
