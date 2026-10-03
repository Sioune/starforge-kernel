param(
  [string]$Root = 'C:\Starforge',
  [string]$TaskName = 'StarforgeKernelProduction',
  [string]$NodeExecutable = 'C:\Program Files\nodejs\node.exe',
  [Parameter(Mandatory=$true)][string]$PowerShellExecutable,
  [Parameter(Mandatory=$true)][string]$BackupDirectory,
  [int]$Port = 8788
)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
$shared = Join-Path $Root 'shared'
$current = Join-Path $Root 'current'
$runner = Join-Path $shared 'service-runner.mjs'
$envFile = Join-Path $shared 'production.env'
$configFile = Join-Path $shared 'service-supervisor.json'
$launcher = Join-Path $current 'scripts\start-production-supervisor.vbs'
foreach ($file in @($NodeExecutable, $PowerShellExecutable, $runner, $envFile, $launcher)) {
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing required file: $file" }
  if ($file.Contains('"')) { throw 'Quotes in task paths are unsupported' }
}
if (@(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue).Count) {
  throw 'Stop the previous API and verify maintenance intent before installing; refusing overlapping services.'
}
$task = Get-ScheduledTask -TaskName $TaskName
if ($task.State -eq 'Running') { throw 'Previous task must be stopped before installing' }
$backupResolved = [IO.Path]::GetFullPath($BackupDirectory)
if ($backupResolved -eq $Root -or $backupResolved -eq $shared) { throw 'Use a dedicated backup directory' }
New-Item -ItemType Directory -Path $backupResolved -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $backupResolved "$TaskName.xml"), (Export-ScheduledTask -TaskName $TaskName))
$watchdogName = "$TaskName`Watchdog"
$existingWatchdog = Get-ScheduledTask -TaskName $watchdogName -ErrorAction SilentlyContinue
if ($existingWatchdog) {
  [IO.File]::WriteAllText((Join-Path $backupResolved "$watchdogName.xml"), (Export-ScheduledTask -TaskName $watchdogName))
}
if (Test-Path -LiteralPath $configFile) { Copy-Item -LiteralPath $configFile -Destination (Join-Path $backupResolved 'service-supervisor.json') }
$config = @{
  stateDir = Join-Path $shared 'service-supervisor'
  cwd = $current
  node = $NodeExecutable
  powershell = $PowerShellExecutable
  args = @("--env-file=$envFile", $runner)
  port = $Port
  healthUrl = "http://127.0.0.1:$Port/api/health"
}
[IO.File]::WriteAllText($configFile, ($config | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wscript.exe" -Argument "//B //Nologo `"$launcher`" `"$NodeExecutable`" `"$configFile`"" -WorkingDirectory $current
# Preserve the original account, interactive logon and privilege level; no SYSTEM/UAC changes.
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Set-ScheduledTask -TaskName $TaskName -Action $action -Settings $settings | Out-Null
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $watchdogName -Action $action -Trigger $trigger -Settings $settings -Principal $task.Principal -Force | Out-Null
Write-Output "Installed $TaskName + $watchdogName. Desired mode defaults stopped; explicitly start only after release acceptance preparation."
