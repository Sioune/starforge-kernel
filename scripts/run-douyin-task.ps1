param(
  [Parameter(Mandatory = $true)]
  [string]$TaskId,
  [Parameter(Mandatory = $true)]
  [string]$KernelApi,
  [string]$NodePath = "",
  [int]$CdpPort = 9350,
  [string]$ProfileDir = "data\browser-profiles\douyin"
)

$ErrorActionPreference = "Stop"
& (Join-Path $PSScriptRoot "start-douyin-browser.ps1") -Port $CdpPort -ProfileDir $ProfileDir
$Node = if ($NodePath) { $NodePath } else { (Get-Command node -ErrorAction Stop).Source }
$Script = Join-Path $PSScriptRoot "douyin-publisher.mjs"
& $Node $Script --taskId $TaskId --kernelApi $KernelApi --cdpUrl "http://127.0.0.1:$CdpPort"
exit $LASTEXITCODE
