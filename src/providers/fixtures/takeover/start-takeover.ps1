param([string]$JobId, [string]$ControllerMode, [string]$Model, [string]$KernelApi,
  [int]$CdpPort, [string]$WorkerSlot, [string]$ProfileDir, [switch]$SkipChromeStart)
$ErrorActionPreference = 'Stop'
if ($env:STARFORGE_TAKEOVER_TEST -ne 'isolated') { throw 'Test fixture only' }
if (-not $SkipChromeStart) { throw 'Fixture must not start Chrome' }
& $env:STARFORGE_TEST_NODE (Join-Path $PSScriptRoot 'controller.mjs') $JobId
exit $LASTEXITCODE
