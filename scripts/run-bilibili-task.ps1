param(
  [Parameter(Mandatory = $true)]
  [string]$TaskId,
  [string]$KernelApi = "http://127.0.0.1:8787",
  [int]$CdpPort = 9360,
  [string]$ProfileDir = "data\browser-profiles\bilibili"
)

$ErrorActionPreference = "Stop"
& (Join-Path $PSScriptRoot "start-bilibili-browser.ps1") -Port $CdpPort -ProfileDir $ProfileDir
$Node = (Get-Command node -ErrorAction Stop).Source
$Script = Join-Path $PSScriptRoot "bilibili-publisher.mjs"
& $Node $Script --taskId $TaskId --kernelApi $KernelApi --cdpUrl "http://127.0.0.1:$CdpPort"
exit $LASTEXITCODE
