param(
  [Parameter(Mandatory = $true)]
  [string]$TaskId,
  [Parameter(Mandatory = $true)]
  [string]$KernelApi,
  [string]$NodePath = "",
  [int]$CdpPort = 9340,
  [string]$ProfileDir = "data\browser-profiles\xiaohongshu"
)

$ErrorActionPreference = "Stop"
throw "小红书浏览器发布器已停用：请在发行中心使用人工辅助材料，并由人工回填发布结果。"
& (Join-Path $PSScriptRoot "start-xiaohongshu-browser.ps1") -Port $CdpPort -ProfileDir $ProfileDir
$Node = if ($NodePath) { $NodePath } else { (Get-Command node -ErrorAction Stop).Source }
$Script = Join-Path $PSScriptRoot "xiaohongshu-publisher.mjs"
& $Node $Script --taskId $TaskId --kernelApi $KernelApi --cdpUrl "http://127.0.0.1:$CdpPort"
exit $LASTEXITCODE
