param(
  [Parameter(Mandatory = $true)]
  [string]$TaskId,
  [Parameter(Mandatory = $true)]
  [string]$KernelApi,
  [string]$NodePath = "",
  [int]$CdpPort = 9330,
  [string]$ProfileDir = "data\browser-profiles\kuaishou"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot "start-kuaishou-browser.ps1") -Port $CdpPort -ProfileDir $ProfileDir

$Node = if ($NodePath) { $NodePath } else { (Get-Command node -ErrorAction Stop).Source }
$Script = Join-Path $PSScriptRoot "kuaishou-publisher.mjs"
& $Node $Script --taskId $TaskId --kernelApi $KernelApi --cdpUrl "http://127.0.0.1:$CdpPort"
exit $LASTEXITCODE
