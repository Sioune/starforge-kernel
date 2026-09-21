param(
  [int]$Port = 9350,
  [string]$ProfileDir = "data\browser-profiles\douyin"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$ResolvedProfile = if ([System.IO.Path]::IsPathRooted($ProfileDir)) {
  [System.IO.Path]::GetFullPath($ProfileDir)
} else {
  [System.IO.Path]::GetFullPath((Join-Path $Root $ProfileDir))
}
New-Item -ItemType Directory -Force -Path $ResolvedProfile | Out-Null

$ChromeCandidates = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$Chrome = $ChromeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $Chrome) { throw "未找到 Google Chrome" }

$CdpUrl = "http://127.0.0.1:$Port"
$ExistingCdp = $false
try {
  Invoke-RestMethod -Uri "$CdpUrl/json/version" -TimeoutSec 2 | Out-Null
  $ExistingCdp = $true
} catch {}
if ($ExistingCdp) {
  $Listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  $ProcessInfo = if ($Listener) { Get-CimInstance Win32_Process -Filter "ProcessId = $($Listener.OwningProcess)" -ErrorAction SilentlyContinue } else { $null }
  if ($ProcessInfo -and $ProcessInfo.CommandLine -and $ProcessInfo.CommandLine.Contains("--user-data-dir=$ResolvedProfile")) {
    exit 0
  }
  # 9350 是抖音专用端口。若它属于另一部剧的隔离 Profile，关闭该专用
  # Chrome 后再切换；不会触碰普通 Chrome、快手、小红书或即梦浏览器。
  if ($Listener -and $ProcessInfo -and $ProcessInfo.CommandLine -match "remote-debugging-port=$Port") {
    Stop-Process -Id $Listener.OwningProcess -Force
    Start-Sleep -Milliseconds 600
  } else {
    throw "抖音专用 CDP 端口 $Port 被非抖音进程占用"
  }
}

Start-Process -FilePath $Chrome -WindowStyle Normal -ArgumentList @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=$ResolvedProfile",
  "--no-first-run",
  "--no-default-browser-check",
  "https://creator.douyin.com/creator-micro/content/upload?enter_from=dou_web"
) | Out-Null

$Ready = $false
for ($i = 0; $i -lt 30; $i += 1) {
  Start-Sleep -Milliseconds 500
  try {
    Invoke-RestMethod -Uri "$CdpUrl/json/version" -TimeoutSec 2 | Out-Null
    $Ready = $true
    break
  } catch {}
}
if (-not $Ready) { throw "抖音浏览器工作区启动后未开放 CDP 端口 $Port" }
