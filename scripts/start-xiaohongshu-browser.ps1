param(
  [int]$Port = 9340,
  [string]$ProfileDir = "data\browser-profiles\xiaohongshu"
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
try {
  Invoke-RestMethod -Uri "$CdpUrl/json/version" -TimeoutSec 2 | Out-Null
  exit 0
} catch {}

Start-Process -FilePath $Chrome -WindowStyle Normal -ArgumentList @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=$ResolvedProfile",
  "--no-first-run",
  "--no-default-browser-check",
  "https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=video"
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
if (-not $Ready) { throw "小红书浏览器工作区启动后未开放 CDP 端口 $Port" }
