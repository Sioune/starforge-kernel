param(
  [Parameter(Mandatory = $true)][ValidatePattern('^jta_[A-Za-z0-9-]+$')][string]$AttemptId,
  [Parameter(Mandatory = $true)][string]$TakeoverScript,
  [string]$DeterministicScript = '',
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9_-]+$')][string]$JobId,
  [ValidateSet('Codex', 'DeepSeekCompatible')][string]$ControllerMode = 'Codex',
  [string]$Model = 'gpt-6.3-astra',
  [Parameter(Mandatory = $true)][string]$KernelApi,
  [int]$CdpPort = 9222,
  [ValidateSet('A', 'B')][string]$WorkerSlot = 'A',
  [string]$ProfileDir = 'chrome-profile'
)
$ErrorActionPreference = 'Stop'
# 公网令牌启用后，内核接口需要认证：wrapper 自己也要带内部令牌
$AuthHeaders = @{}
if ($env:KERNEL_INTERNAL_TOKEN) { $AuthHeaders["x-starforge-session"] = $env:KERNEL_INTERNAL_TOKEN }
if ($env:KERNEL_WORKSPACE_KEY) { $AuthHeaders["x-starforge-workspace"] = $env:KERNEL_WORKSPACE_KEY }
. (Join-Path $PSScriptRoot 'start-no-console-process.ps1')

# The service is launched with an absolute node path, not necessarily with node on PATH.
# The deterministic DeepSeek-compatible takeover must use the same node executable.
function Resolve-NodeExecutable {
  $candidates = @($env:KERNEL_NODE_EXECUTABLE, $env:STARFORGE_TEST_NODE, (Get-Command node -ErrorAction SilentlyContinue).Source)
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  if ($programFilesX86) { $candidates += (Join-Path $programFilesX86 'nodejs\node.exe') }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
  }
  throw 'node.exe not found for the Jimeng deterministic takeover; set KERNEL_NODE_EXECUTABLE.'
}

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
$TaskResponse = Invoke-RestMethod -Headers $AuthHeaders -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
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
$TaskResponse = Invoke-RestMethod -Headers $AuthHeaders -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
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
# This checkpoint is already governed by the bound task and deterministic driver.
# A model acknowledgement adds no authority and must not block it on inference.

# Re-read immediately before collection. A user cancellation is never overridden by a stale launch.
$LatestResponse = Invoke-RestMethod -Headers $AuthHeaders -Uri "$KernelApi/api/browser-automation/jimeng/tasks/$JobId" -TimeoutSec 10
if (-not (Test-ActiveBoundTask $LatestResponse.task)) { exit 0 }
if ($DeterministicScript -and -not (Test-SubmittedTask $LatestResponse.task)) {
  $Action = if ([string]$LatestResponse.task.state -in @('awaiting_confirmation', 'auto_confirming')) { 'submit' } else { 'prepare' }
  $Node = Resolve-NodeExecutable
  & $Node $WatchScript $Action --jobId $JobId --kernelApi $KernelApi --cdpUrl $CdpUrl --workerSlot $WorkerSlot --profileDir $ProfileDir
  exit $LASTEXITCODE
}
if (-not (Test-SubmittedTask $LatestResponse.task)) { throw 'Submission evidence disappeared; refusing collection on an unverified task.' }
$Node = Resolve-NodeExecutable
& $Node $WatchScript watch --jobId $JobId --kernelApi $KernelApi --cdpUrl $CdpUrl --workerSlot $WorkerSlot --profileDir $ProfileDir
exit $LASTEXITCODE
